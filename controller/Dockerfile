# docker CLI + compose plugin, plus Node for the controller. No npm packages.
FROM docker:27-cli
RUN apk add --no-cache nodejs
WORKDIR /app
COPY src ./src
ENV CONTROL_HOST=0.0.0.0 CONTROL_PORT=8090 KIT_DIR=/kit
USER root
EXPOSE 8090
CMD ["node", "src/controller.mjs"]
