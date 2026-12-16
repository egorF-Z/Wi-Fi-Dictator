FROM node:24.11.1-alpine3.22
WORKDIR /app
COPY enterprise/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts
COPY enterprise/ ./
USER node
CMD ["node", "aggregate-writer.mjs"]
