#!/usr/bin/env bash
set -euo pipefail

# Fshin imazhet Docker të papërdorura (dangling) më të vjetra se 24 orë
docker image prune -f --filter "until=24h" > /dev/null 2>&1

# Kërkon kontroll shëndetësor nga API jonë lokale
curl -s http://127.0.0.1:4000/api/services/check > /dev/null || true