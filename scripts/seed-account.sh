curl -X POST http://127.0.0.1:2580/xrpc/localhost.vivarium.createAccount \
  -H 'content-type: application/json' \
  -d '{"handle":"alice.vivarium.test"}'

curl -X POST http://127.0.0.1:2580/xrpc/localhost.vivarium.seedRecords \
  -H 'content-type: application/json' \
  -d '{
    "writes": [
      {
        "repo": "alice.vivarium.test",
        "collection": "app.bsky.actor.profile",
        "rkey": "self",
        "record": {
          "$type": "app.bsky.actor.profile",
          "displayName": "Alice (Test)",
          "description": "A local test profile for offline development."
        }
      }
    ]
  }'
