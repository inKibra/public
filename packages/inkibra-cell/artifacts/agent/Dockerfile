# A repository cell's container: real git and the agent (agent.ts).
FROM oven/bun:1.4.4-alpine
RUN apk add --no-cache git ca-certificates
WORKDIR /agent
COPY agent.ts hook.ts ./
COPY hooks ./hooks
RUN chmod +x hooks/pre-receive
ENV PORT=8080 AGENT_DIR=/data AGENT_HOOKS=/agent/hooks
EXPOSE 8080
CMD ["bun", "/agent/agent.ts"]
