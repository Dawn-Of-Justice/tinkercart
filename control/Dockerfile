# Control side of the demo (fault panel, agent, provider sandbox, loadgen); compose picks the script.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
# repro.mjs loads shop code from outside /app (/deployed/shop/src, /shop-src): let it find the
# same libraries (the shop's dependencies are a subset of these).
RUN ln -s /app/node_modules /node_modules
USER node
CMD ["node", "src/admin.js"]
