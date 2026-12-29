"""The limits on keys minted in LiteLLM. LiteLLM loads this file from beside its config.

LiteLLM's own default_key_generate_params and upperbound_key_generate_params apply to every key, so they would give the
gate's key an expiry and refuse its budget. These hooks leave that one key alone.
"""

import hashlib
import os
from datetime import datetime, timedelta, timezone

from litellm.litellm_core_utils.duration_parser import duration_in_seconds

DEFAULT_BUDGET_USD = float(os.environ["MINTED_KEY_DEFAULT_BUDGET_USD"])
MAX_BUDGET_USD = float(os.environ["MINTED_KEY_MAX_BUDGET_USD"])
MAX_DAYS = int(os.environ["MINTED_KEY_MAX_DAYS"])
GATE_KEY_SHA256 = os.environ["GATE_KEY_SHA256"]
BUDGET_PERIOD = "30d"
# A calendar month, which LiteLLM writes as 1mo, can be 28 days.
SHORTEST_PERIOD_SECONDS = 28 * 86400
# LiteLLM sets the expiry a moment before or after this file reads the clock.
CLOCK_SLACK = timedelta(minutes=5)


def _is_gate_key(key):
    if not key:
        return False
    return GATE_KEY_SHA256 in (key, hashlib.sha256(key.encode()).hexdigest())


async def fill_defaults(data):
    """custom_key_generate: what a new key gets for each limit left blank."""
    if not _is_gate_key(data.key):
        if data.max_budget is None:
            data.max_budget = min(DEFAULT_BUDGET_USD, MAX_BUDGET_USD)
        if data.budget_duration is None:
            data.budget_duration = BUDGET_PERIOD
        if data.duration is None:
            data.duration = f"{MAX_DAYS}d"
    return {"decision": True}


def _problem(key):
    if key.max_budget is None or key.max_budget > MAX_BUDGET_USD:
        return f"Set a max budget of at most {MAX_BUDGET_USD:g} USD."
    if key.budget_duration is not None and duration_in_seconds(key.budget_duration) < SHORTEST_PERIOD_SECONDS:
        return "The budget may reset monthly (30d) at most."
    expires = key.expires
    if isinstance(expires, str):
        expires = datetime.fromisoformat(expires.replace("Z", "+00:00"))
    if expires is not None and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires is None or expires > datetime.now(timezone.utc) + timedelta(days=MAX_DAYS) + CLOCK_SLACK:
        return f"Set an expiry of at most {MAX_DAYS} days (duration {MAX_DAYS}d)."
    return None


async def enforce_limits(request):
    """custom_key_policy: the limits a key has after it is minted, edited or regenerated."""
    if request.existing_key is None:
        exempt = _is_gate_key(getattr(request.request, "key", None))
    else:
        exempt = _is_gate_key(request.existing_key.token)
    problem = None if exempt else _problem(request.effective_key)
    return {"decision": True} if problem is None else {"decision": False, "message": problem}
