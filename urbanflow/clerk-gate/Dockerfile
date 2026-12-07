# node:22-alpine, pinned 2026-12-08.
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS build
WORKDIR /gate
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm ci --omit=dev

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
ENV NODE_ENV=production
WORKDIR /gate
COPY --from=build /gate/package.json ./
COPY --from=build /gate/node_modules ./node_modules
COPY --from=build /gate/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "dist/main.js", "gate"]
