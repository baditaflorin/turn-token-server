.PHONY: up down logs test build

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f

build:
	docker compose build

# Test the running server — pretty-prints the credential response
test:
	@curl -sf http://localhost:3000/credentials | python3 -m json.tool \
		|| echo "Server not reachable — is it running? (make up)"

# Generate a secure random secret suitable for TURN_SECRET
secret:
	@openssl rand -hex 32
