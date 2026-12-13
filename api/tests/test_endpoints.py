NEW_ENDPOINT = {"url": "https://shopco.com/webhooks", "event_types": ["order.paid"]}


async def test_create_endpoint(client, shopco):
    response = await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)

    assert response.status_code == 201
    assert response.json()["url"] == "https://shopco.com/webhooks"
    assert response.json()["secret"].startswith("whsec_")


async def test_list_does_not_show_secret(client, shopco):
    await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)

    response = await client.get("/endpoints", headers=shopco)

    assert response.status_code == 200
    assert len(response.json()) == 1
    assert "secret" not in response.json()[0]


async def test_tenant_cannot_access_another_tenant_endpoint(client, shopco, bookco):
    created = await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)
    url = f"/endpoints/{created.json()['id']}"

    read = await client.get(url, headers=bookco)
    change = await client.patch(url, headers=bookco, json={"active": False})
    delete = await client.delete(url, headers=bookco)

    assert read.status_code == 404
    assert change.status_code == 404
    assert delete.status_code == 404

    still_there = await client.get(url, headers=shopco)
    assert still_there.status_code == 200
