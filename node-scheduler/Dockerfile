FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src ./src

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 3100

CMD ["node", "src/index.js"]
