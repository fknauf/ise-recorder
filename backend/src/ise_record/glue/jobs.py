"""
background job implementation + accessor for the job-slot semaphore
"""

import asyncio
from contextlib import ExitStack
import logging
from typing import Annotated

from anyio import Path
from fastapi import Depends

from ise_record.core.postprocess import postprocess_recording
from ise_record.core.reporting import send_report
from ise_record.glue.settings import SettingsDep
from ise_record.settings import SmtpSettings

logger = logging.getLogger(__name__)


async def postprocessing_task(
    recording_path: Path,
    report_recipient: str | None,
    smtp_settings: SmtpSettings | None,
    jobs_semaphore: asyncio.Semaphore,
    context: ExitStack,
) -> None:
    """
    Postprocessing job function, i.e. processes a recording and sends a report mail

    :param recording_path Path of the recording on disk
    :param report_recipient Recipient address for the completion report
    :param smtp_settings SMTP mailer configuration
    :param jobs_semaphore semaphore to wait for a slot to do the processing, to limit parallelism
    :param context exit stack that holds the claim that this recording is rendering, which must be
           released after rendering has concluded.
    """
    with context:
        async with jobs_semaphore:
            job_result = await postprocess_recording(recording_path)

    if smtp_settings is not None:
        if report_recipient is not None:
            await send_report(
                smtp_settings=smtp_settings,
                recipient=report_recipient,
                job_title=recording_path.name,
                result=job_result,
            )
    else:
        logger.debug("Not sending report: SMTP not configured.")


async def _get_jobs_semaphore(settings: SettingsDep) -> asyncio.Semaphore:
    """Global jobs semaphore, allows waiting for a slot to run"""
    return asyncio.Semaphore(settings.max_parallel_jobs)


JobsSemaphoreDep = Annotated[asyncio.Semaphore, Depends(_get_jobs_semaphore, scope="lifespan")]
