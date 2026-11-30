.PHONY: build run test deps lint clean help

BIN     := bin/server
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")

## build: compile the server binary
build:
	@mkdir -p bin
	go build -ldflags="-s -w -X 'github.com/ali-sab/cloudbackupserver/backend/internal/api.Version=$(VERSION)'" -o $(BIN) ./cmd/server

## run: run the server locally (set the variables of .env.example in the environment first)
run:
	go run ./cmd/server

## test: run the unit tests (they use temporary SQLite files)
test:
	go test -v -race ./...

## deps: download and tidy Go modules
deps:
	go mod tidy
	go mod verify

## lint: run golangci-lint (must be installed separately)
lint:
	golangci-lint run ./...

## clean: remove build artefacts
clean:
	rm -rf bin/

## help: list available targets
help:
	@grep -E '^## ' Makefile | sed 's/## //'
