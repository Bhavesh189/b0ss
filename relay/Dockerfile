# Tiny AI relay. No npm packages.
FROM node:22-alpine
WORKDIR /app
COPY src ./src
ENV RELAY_HOST=0.0.0.0 RELAY_PORT=8070
USER node
EXPOSE 8070
CMD ["node", "src/relay.mjs"]
