# Denzel Workers

Cloudflare CDN Worker implementation for the denzel deployment system.

## Workers

### CDN Worker

A Cloudflare Worker for serving R2-stored content with caching and image transformation.

**Location**: `workers/cdn-worker/`

**Features**:

- Multi-bucket support via path-based routing
- Path-based authorization (only `/public/` paths allowed)
- Aggressive edge and client caching
- Optional Cloudflare Image Transformations via query params
- ETag support for conditional requests

**Path Pattern**:

```text
/{bucketName}/{mediaType}/{privacyLevel}/{contentType}/{ownerId}/{year}/{month}/{day}/{id}.{extension}
```


## Development

```bash
# Type check
bun run check:tsc

# Build
bun run build

# Development mode (watch)
bun run dev
```

## Usage

This package provides the Denzel CDN worker used by `@inkibra/denzel-cli`.
Deploy and manage it through:

```bash
inkibra-denzel cdn-workers <deploy|tail|dry-run|set-secrets>
```

