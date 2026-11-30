.PHONY: setup up down ps logs build \
        test test-backend test-backend-pi test-frontend \
        clean help

# ---- Setup ---------------------------------------------------------------

## setup: install all dependencies (Go modules + npm packages)
setup:
	@echo "==> Setting up .env"
	@test -f .env || (cp .env.example .env && echo "    Created .env from .env.example — edit it before continuing")
	@echo "==> Installing Go dependencies"
	cd backend && go mod tidy
	@echo "==> Installing frontend dependencies"
	cd frontend && npm install
	@echo ""
	@echo "Done! Next steps:"
	@echo "  1. Edit .env (set PUBLIC_ORIGIN, ACCOUNT_MANAGER_URL, JWT_ISSUER and both OAuth client secrets)"
	@echo "  2. Run 'make up' to start the server"

# ---- Docker Compose -------------------------------------------------------

## up: create the data directory, rebuild the image and start the server
up:
	mkdir -p -m 700 data
	docker compose up -d --build
	@echo "Health check: http://127.0.0.1:8085/backup/healthz"

## down: stop all services
down:
	docker compose down

## ps: show running service status
ps:
	docker compose ps

## logs: follow the server log (Ctrl-C to exit)
logs:
	docker compose logs -f

## build: rebuild all Docker images
build:
	docker compose build

# ---- Testing --------------------------------------------------------------

## test: run all tests (backend unit + frontend)
test: test-backend test-frontend

## test-backend: run Go unit tests (no database required)
test-backend:
	cd backend && go test -v -race ./...

## test-backend-pi: run Go tests in a memory-limited container
test-backend-pi:
	docker run --rm -m 900m --oom-score-adj=1000 --user "$$(id -u):$$(id -g)" -e HOME=/tmp -e GOFLAGS=-buildvcs=false -v "$(CURDIR)/backend:/src" -w /src golang:1.27.4-bookworm go test -p=1 ./...

## test-frontend: run Jest tests
test-frontend:
	cd frontend && npm test -- --ci

# ---- Misc ----------------------------------------------------------------

## clean: remove local build artefacts and node_modules
clean:
	cd backend && rm -rf bin/
	cd frontend && rm -rf node_modules/ dist/

## help: list available make targets
help:
	@grep -E '^## ' Makefile | sed 's/## //'
