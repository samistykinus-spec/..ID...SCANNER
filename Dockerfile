FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV DB_PATH=/var/data/attendance.sqlite

EXPOSE 3000

CMD ["node", "server.ts"]
