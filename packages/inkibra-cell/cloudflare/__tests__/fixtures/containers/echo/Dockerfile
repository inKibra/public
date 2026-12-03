# A small HTTP server for the containers drill: it answers what it was
# asked, who it is, and what it was started with.
FROM oven/bun:1-alpine
COPY server.ts /server.ts
EXPOSE 8080 9090
CMD ["bun", "/server.ts"]
