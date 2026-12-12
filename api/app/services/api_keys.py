import hashlib
import hmac
import secrets 
from app.config import settings
KEY_PREFIX="hk_live_"
def hash_api_key(raw_key: str)->str:
    return hmac.new(
        settings.api_key_salt.encode(),
        raw_key.encode(),
        hashlib.sha256
    ).hexdigest()

def generate_api_key() -> tuple[str, str, str]:
    raw_key = KEY_PREFIX + secrets.token_urlsafe(32)
    key_prefix = raw_key[: len(KEY_PREFIX) + 4]
    key_hash = hash_api_key(raw_key)
    return raw_key, key_prefix, key_hash
