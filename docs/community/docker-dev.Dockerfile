FROM node:22.22.2-bookworm-slim AS node
FROM maven:3.9.9-eclipse-temurin-21 AS maven

FROM ubuntu:22.04
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git openjdk-21-jdk-headless openssl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=maven /usr/share/maven /usr/share/maven
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s /usr/share/maven/bin/mvn /usr/local/bin/mvn
WORKDIR /workspace
CMD ["bash"]
