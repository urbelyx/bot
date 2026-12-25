FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY package.json ./
# MAX API: цепочка от Russian Trusted Root CA, которого нет в наборе Node (certs/README.md).
COPY certs/russian-trusted-root-ca.crt /app/certs/russian-trusted-root-ca.crt
ENV NODE_EXTRA_CA_CERTS=/app/certs/russian-trusted-root-ca.crt
# Место чтения MAX при опросе (BOT_STATE_DIR); сюда же подключается том, чтобы оно пережило обновление бота.
RUN mkdir /state && chown node:node /state
USER node
EXPOSE 3200
CMD ["node", "dist/main.js"]
