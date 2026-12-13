from app.services.api_keys import generate_api_key, hash_api_key


def test_same_key_gives_same_hash():
    assert hash_api_key("hk_live_abc") == hash_api_key("hk_live_abc")


def test_different_keys_give_different_hashes():
    assert hash_api_key("hk_live_abc") != hash_api_key("hk_live_xyz")


def test_generated_key_matches_its_prefix_and_hash():
    raw_key, key_prefix, key_hash = generate_api_key()

    assert raw_key.startswith("hk_live_")
    assert raw_key.startswith(key_prefix)
    assert hash_api_key(raw_key) == key_hash