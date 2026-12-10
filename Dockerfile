FROM oven/bun:1.4.4-alpine
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production
COPY src ./src
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
