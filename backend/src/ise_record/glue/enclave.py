"""
Module for user-specific enclaves. Every user has a storage directory of his own and runtime state
associated with the recordings in that directory. In unauthenticated deployments there is just one
enclave that's not associated with a user because there are no users.

In this module, that state is defined and exported as a fastapi dependable.
"""

from collections.abc import Callable, Generator
from contextlib import AbstractContextManager, contextmanager
import shutil
from typing import Annotated, Any, NamedTuple
from urllib.parse import quote

from aiorwlock import RWLock
import anyio
from anyio import Path
from fastapi import Depends, HTTPException, status
from pydantic import Field

from ise_record.core.auth import DownloadTotpAuthority
from ise_record.core.recordings import (
    classify_disk_state,
    RecordingActivity,
    RecordingBusy,
    RecordingDiskState,
    RecordingInfo,
    RecordingTracker,
)
from ise_record.core.user_home import prepare_user_home_dir
from ise_record.glue.auth import UserInfoDep
from ise_record.glue.settings import SettingsDep


class DownloadLinks(NamedTuple):
    """Download URLs for a recording"""

    rendered: str | None
    raw_data: str | None


class Enclave:
    """
    Runtime state of an enclave: storage directory, currently busy recordings, totp authorities
    """

    def __init__(self, user_digest: str | None, home_dir: Path) -> None:
        self._user_digest = user_digest
        self._home_dir = home_dir
        self._recordings_dir = home_dir / "recordings"
        self._tracker = RecordingTracker()
        self._download_totp = DownloadTotpAuthority()

        # lock on the home dir to prevent concurrent purges and file system inspection. This could
        # be a per-recording lock, but I don't expect that purges will ever become so high-volume
        # per user that it'll make a noticeable difference, and this way means fewer moving parts.
        self._fs_lock = RWLock()

    def user_digest(self) -> str | None:
        """stable identifier for a user. None in unauthenticated deployments"""
        return self._user_digest

    def recording_dir(self, recording: str) -> Path:
        """The path where a recording is stored in this enclave"""
        return self._recordings_dir / recording

    @contextmanager
    def _claim(
        self, fn: Callable[[Path], AbstractContextManager[Any]], recording: str, detail: str
    ) -> Generator[None]:
        try:
            with fn(self.recording_dir(recording)):
                yield
        except RecordingBusy as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Recording {recording} is in use and currently not {detail}",
            ) from exc

    def claim_rendering(self, recording: str) -> AbstractContextManager[None]:
        """
        context manager that marks a recording as rendering. Will throw 409 if the recording is
        in an incompatible state.
        """
        return self._claim(self._tracker.claim_rendering, recording, "renderable")

    @contextmanager
    def claim_purging(self, recording: str) -> Generator[None]:
        """
        context manager that marks a recording as being purged. Will throw 409 if the recording is
        in an incompatible state.
        """
        with self._claim(self._tracker.claim_purging, recording, "purgeable"):
            yield
            self._download_totp.forget(recording)

    def claim_upload(self, recording: str) -> AbstractContextManager[None]:
        """
        context manager that marks a recording as accepting an upload. Will throw 409 if the
        recording is in an incompatible state.
        """
        return self._claim(self._tracker.claim_uploading, recording, "accepting uploads")

    def claim_zipping(self, recording: str) -> AbstractContextManager[None]:
        """context manager that marks the recording as being zipped (in a raw-data download)"""
        return self._claim(self._tracker.claim_zipping, recording, "downloadable")

    async def disk_state(self, recording: str) -> RecordingDiskState:
        """Determine the on-disk state of a recording"""
        async with self._fs_lock.reader_lock:
            state, _ = await classify_disk_state(self.recording_dir(recording))
            return state

    def activity(self, recording: str) -> RecordingActivity:
        """
        Determine the activity (if any) that's currently performed on the recording (is it being
        rendered, purged, or accepting a chunk upload?)
        """
        return self._tracker.activity(self.recording_dir(recording))

    async def streaming(self, recording: str) -> bool:
        """
        Determine whether the recording is currently being streamed to the backend, i.e. whether
        we should expect that more chunks could arrive. Heuristic.
        """
        async with self._fs_lock.reader_lock:
            return await self._tracker.streaming(self.recording_dir(recording))

    async def classify(self, recording: str) -> RecordingInfo:
        """
        Collect disk state, activity, streaming state, and size for a recording.
        """
        async with self._fs_lock.reader_lock:
            return await self._tracker.classify(self.recording_dir(recording))

    async def classify_all(self) -> list[RecordingInfo]:
        """Classify all recordings in this enclave for display/download in the frontend"""
        async with self._fs_lock.reader_lock:
            if not await self._recordings_dir.is_dir():
                return []

            return [
                await self._tracker.classify(rec_dir)
                async for rec_dir in self._recordings_dir.iterdir()
                if await rec_dir.is_dir(follow_symlinks=False)
            ]

    async def purge(self, recording: str) -> None:
        """Delete a recording and all its raw data"""
        async with self._fs_lock.writer_lock:
            await anyio.to_thread.run_sync(shutil.rmtree, self.recording_dir(recording))

    def generate_totp(self, recording: str) -> str:
        """Generate a TOTP for the download of a finished recording"""
        return self._download_totp.generate(recording)

    def generate_download_links(self, recording: str) -> DownloadLinks:
        """
        Generate download links for the finished recording and raw data, with a TOTP attached.

        The finished-recording link may be aspirational, i.e. it is generated even if the finished
        recording is unavailable. Caller decides from other information whether it can be used.
        """
        if self.user_digest() is None:
            return DownloadLinks(None, None)

        totp = self.generate_totp(recording)
        base_url = f"downloads/{self.user_digest()}/{quote(recording, safe='')}"

        return DownloadLinks(
            rendered=f"{base_url}?totp={totp}", raw_data=f"{base_url}/raw?totp={totp}"
        )

    def verify_totp(self, totp: str, recording: str) -> bool:
        """Verify a TOTP allows for the download of the specified recording"""
        return self._download_totp.verify(totp, recording)


def _get_enclave_registry() -> dict[str | None, Enclave]:
    return dict[str | None, Enclave]()


EnclaveRegistryDep = Annotated[
    dict[str | None, Enclave], Depends(_get_enclave_registry, scope="lifespan")
]


async def _get_enclave(
    enclaves: EnclaveRegistryDep,
    settings: SettingsDep,
    user_info: UserInfoDep,
) -> Enclave:
    """
    Get the enclave associated with the currently authenticated user, or in unauthenticated
    deployments the global enclave.
    """
    if settings.auth_required and user_info is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="auth required but no authenticated user in get_enclave",
        )

    digest = user_info.stable_digest() if user_info is not None else None

    if digest not in enclaves:
        if user_info is None:
            home_dir = settings.destdir
        else:
            home_dir = await prepare_user_home_dir(user_info, settings.destdir)

        return enclaves.setdefault(digest, Enclave(digest, home_dir))

    return enclaves[digest]


async def _get_enclave_by_user_digest(
    enclaves: EnclaveRegistryDep,
    user_digest: Annotated[str, Field(pattern=r"\A[0-9a-f]+\z")],
) -> Enclave | None:
    """Get the enclave associated with the user_digest request parameter"""

    # A valid user_digest may not be in enclaves here if a download link is clicked before the
    # frontend requested a listing of downloads (which populates enclaves[user_digest]). In that
    # case it'll not have a valid TOTP anyway, so this is fine.
    if user_digest not in enclaves:
        return None

    return enclaves[user_digest]


EnclaveDep = Annotated[Enclave, Depends(_get_enclave)]
EnclaveByUserDigestDep = Annotated[Enclave | None, Depends(_get_enclave_by_user_digest)]
