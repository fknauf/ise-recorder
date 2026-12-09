"""Facilities to make the app settings available as a fastapi dependency"""

from functools import lru_cache
from typing import Annotated

from fastapi import Depends

from ise_record.settings import Settings


@lru_cache
def get_settings() -> Settings:
    """Cached settings loader"""
    return Settings()


SettingsDep = Annotated[Settings, Depends(get_settings, scope="lifespan")]
