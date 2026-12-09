"""
Isolation of the test suite from the deployment environment.

Settings come from ISE_RECORD_* environment variables, and `ise_record.server` builds its
FastAPI app at import time (`app = create_app()`) from `get_settings()`, which is
lru_cached. So anyone who has actually deployed this -- or who merely runs the compose
stack on the same machine -- gets a different app and different settings than CI does, and
watches tests fail for reasons unconnected to their change. Verified before this existed:
`ISE_RECORD_DESTDIR=/tmp/elsewhere pytest` failed three tests in test_server.py.

The scrub runs at import rather than in the fixture because pytest imports conftest before
it collects test modules, which is the only point still ahead of `create_app()`. The
fixture then covers the rest: a cached Settings from an earlier test cannot leak forward.
"""

# pylint: disable=missing-function-docstring
# pylint: disable=redefined-outer-name

from collections.abc import Iterator
import importlib
import os

from anyio import Path
from fastapi.testclient import TestClient
import pytest

from ise_record.glue.settings import get_settings

# matches SettingsConfigDict(env_prefix=...); pydantic matches it case-insensitively, so
# clearing it case-insensitively too avoids a lowercase var slipping through
ENV_PREFIX = "ise_record_"


def scrub_deployment_environment() -> None:
    """Remove every setting the deployment might have configured."""
    for name in [n for n in os.environ if n.lower().startswith(ENV_PREFIX)]:
        del os.environ[name]


scrub_deployment_environment()

# Importing the server builds its module-level app, and a deployment that says nothing about
# authentication refuses to start -- by design, so an open backend is never an accident. Say
# something for the duration of the import only: every test then states for itself which
# kind of deployment it is, and the defaults apply to any test that does not. The harness
# imports the server too, so this has to come first.
os.environ["ISE_RECORD_AUTH"] = "disabled"
importlib.import_module("ise_record.server")

del os.environ["ISE_RECORD_AUTH"]

from ise_record.settings import AuthBackend, OidcSettings, Settings

from .harness import AUDIENCE, observed_app, Provider


@pytest.fixture(autouse=True)
def isolated_settings():
    """Give every test the documented defaults, whatever the machine is configured for."""
    scrub_deployment_environment()
    get_settings.cache_clear()

    yield

    get_settings.cache_clear()


# --- the two kinds of deployment -------------------------------------------

# Plain `settings` (and test_server.py's `client`) is a deployment without authentication; the
# authenticated one is named apart, so that a file holding both kinds of test says in each
# signature which backend it is talking to.


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    """A deployment without authentication, with a destination directory of this test's own."""
    return Settings(destdir=tmp_path, auth=AuthBackend.DISABLED)


@pytest.fixture
def provider() -> Iterator[Provider]:
    """A stand-in OpenID provider, serving discovery and JWKS over a real socket."""
    instance = Provider()
    instance.add_key("key-1")
    instance.start()
    yield instance
    instance.stop()


@pytest.fixture
def auth_settings(provider: Provider, tmp_path: Path) -> Settings:
    return Settings(
        destdir=tmp_path, oidc=OidcSettings(provider_url=provider.issuer, audience=AUDIENCE)
    )


@pytest.fixture
def auth_client(auth_settings: Settings) -> Iterator[TestClient]:
    with TestClient(observed_app(auth_settings)) as test_client:
        yield test_client
