"""
What the whole app shares -- the settings, the enclaves, the job slots, the OIDC state -- is made
by lifespan dependencies, once at startup. FastAPI takes the scope from each use, though, not
from the dependency: a use that leaves out scope="lifespan" does not fail, it quietly makes a
fresh one per request. A semaphore made per request limits nothing, and an enclave registry
made per request forgets every claim.

So whatever is used with scope="lifespan" anywhere has to be used with it everywhere. The
aliases (SettingsDep, JobsSemaphoreDep, ...) are the way to get that right; this is the check
that nobody went around them.
"""

# pylint: disable=missing-function-docstring

from collections.abc import Callable, Iterator
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute

from ise_record.glue.auth import _get_oidc_server_state  # pyright: ignore[reportPrivateUsage]
from ise_record.glue.enclave import _get_enclave_registry  # pyright: ignore[reportPrivateUsage]
from ise_record.glue.jobs import _get_jobs_semaphore  # pyright: ignore[reportPrivateUsage]
from ise_record.glue.settings import get_settings
from ise_record.server import router

Scopes = dict[Callable[..., Any], set[str | None]]


def uses(dependant: Dependant) -> Iterator[Dependant]:
    """Every use of a dependency below this one, however deep, the route's own included."""
    for sub in dependant.dependencies:
        yield sub
        yield from uses(sub)


def scopes_by_dependency(api_router: APIRouter) -> Scopes:
    found: Scopes = {}
    for route in api_router.routes:
        # the router holds endpoints only; one that included another router would need
        # walking into, and should fail here until it does
        assert isinstance(route, APIRoute), route
        for use in uses(route.dependant):
            assert use.call is not None
            found.setdefault(use.call, set()).add(use.scope)
    return found


def mixed(api_router: APIRouter) -> Scopes:
    """The lifespan dependencies that are also used in some other scope."""
    return {
        call: scopes
        for call, scopes in scopes_by_dependency(api_router).items()
        if "lifespan" in scopes and len(scopes) > 1
    }


def test_shared_state_is_used_with_the_lifespan_scope_everywhere():
    assert mixed(router) == {}


def test_the_check_sees_the_app_s_lifespan_dependencies():
    # so that a walk that finds nothing does not pass for one that found nothing wrong
    lifespan_only = {
        call for call, scopes in scopes_by_dependency(router).items() if scopes == {"lifespan"}
    }

    assert {
        get_settings,
        _get_enclave_registry,
        _get_jobs_semaphore,
        _get_oidc_server_state,
    } <= lifespan_only


def test_the_check_catches_a_use_without_the_scope():
    def make_shared() -> object:
        return object()

    def helper(shared: Annotated[object, Depends(make_shared)]) -> object:
        return shared

    toy = APIRouter()

    @toy.get("/right")
    def right(shared: Annotated[object, Depends(make_shared, scope="lifespan")]) -> None:
        del shared

    # the use without the scope is one level down, where it is easiest to miss
    @toy.get("/wrong")
    def wrong(shared: Annotated[object, Depends(helper)]) -> None:
        del shared

    assert set(mixed(toy)) == {make_shared}
