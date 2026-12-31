# Stage 1: Build Frontend
FROM node:20-alpine AS builder

# Install build dependencies for native modules and postinstall cert generation
RUN apk add --no-cache python3 make g++ libc6-compat openssl && ln -sf python3 /usr/bin/python

WORKDIR /app

# Copy dependency manifests and postinstall scripts first to maximize Docker layer cache
COPY package*.json ./
COPY prisma ./prisma
COPY scripts ./scripts

# Install dependencies (postinstall runs fetch-scrcpy-server, prisma generate, generate-cert)
RUN npm install

# Copy remaining source and build frontend
COPY . .
RUN npm run build

# Stage 2: Production Runtime
FROM node:20-alpine

WORKDIR /app

# Install system dependencies
RUN apk add --no-cache \
    android-tools \
    openssl \
    unzip \
    python3 \
    make \
    g++ \
    udev

# Copy dependency manifests & prisma/scripts first so code edits reuse cached node_modules
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/scripts ./scripts

# Install production dependencies
RUN npm install --omit=dev --ignore-scripts

# 1. Fetch scrcpy server (explicitly)
RUN npx @yume-chan/fetch-scrcpy-server v3.3.3

# 2. Generate Prisma Client
RUN npx prisma generate

# 3. Generate certificates (mounted /app/certs overrides at runtime)
RUN mkdir -p certs && node scripts/generate-cert.js

# 4. Rebuild native modules (better-sqlite3)
RUN npm rebuild better-sqlite3

# Copy built frontend, server source, and startup script LAST for fast incremental builds
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src ./src
COPY start.sh .
RUN sed -i 's/\r$//' start.sh && chmod +x start.sh

# Expose port
EXPOSE 8080

# Environment variables
ENV NODE_ENV=production
ENV PORT=8080

# Start the application with ADB server
CMD ["./start.sh"]
