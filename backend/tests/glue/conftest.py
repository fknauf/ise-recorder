"""
Fixtures for the tests that call the FastAPI dependables directly, without a request cycle.
"""

# pylint: disable=missing-function-docstring
# pylint: disable=redefined-outer-name

from anyio import Path
import pytest

from ise_record.settings import OidcSettings, Settings


@pytest.fixture
def auth_settings(tmp_path: Path) -> Settings:
    """
    An authenticated deployment, without the stand-in provider the root conftest's has: the
    dependables only ask whether authentication is on, and nothing here talks to a provider.
    """
    return Settings(
        destdir=tmp_path, oidc=OidcSettings(provider_url="https://idp.example.edu", audience="ise")
    )
