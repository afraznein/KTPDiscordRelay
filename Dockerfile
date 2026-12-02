FROM node:22-alpine

# Install CA certs so HTTPS works
RUN apk add --no-cache ca-certificates && update-ca-certificates

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
USER node
# node directly, not through npm, so Cloud Run's SIGTERM reaches the server.
CMD ["node", "server.js"]
