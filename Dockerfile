# Сборка backend (TypeScript -> dist)
FROM node:22-alpine AS build
WORKDIR /app/backend
COPY backend/package.json ./
RUN npm install --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npx tsc

# Рантайм: backend/dist + frontend (статика раздаётся из ../../frontend относительно dist)
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY backend/package.json ./backend/
RUN cd backend && npm install --omit=dev --no-audit --no-fund
COPY --from=build /app/backend/dist ./backend/dist
COPY frontend ./frontend
EXPOSE 3000
CMD ["node", "backend/dist/server.js"]
