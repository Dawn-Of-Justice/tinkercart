# Control side of the demo (fault panel, agent, provider sandbox, loadgen); compose picks the script.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
USER node
CMD ["node", "src/admin.js"]
