# syntax=docker/dockerfile:1
# The recipe for the server's container image. It has four stages; each
# starts from a base image and only what a stage copies out of another one
# ends up in it. The last stage is what gets deployed.

# --- tex: Node.js plus the TeX Live packages documents can use -------------
FROM node:24-trixie-slim AS tex
# Beamer, TikZ, tcolorbox, the Latin Modern and Palatino fonts and the other
# common packages. texlive-fonts-extra (e.g. FiraSans) is left out: it would
# add more than a gigabyte to the image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      texlive-latex-base texlive-latex-recommended texlive-latex-extra \
      texlive-pictures texlive-fonts-recommended lmodern \
 && rm -rf /var/lib/apt/lists/*

# --- build: install every dependency and build the web app -----------------
FROM node:24-trixie-slim AS build
WORKDIR /app
# Copy only the package files first. Docker reuses a stage's earlier steps
# when their inputs are unchanged, so editing code doesn't reinstall packages.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build

# --- test: run the test suite against real TeX Live ------------------------
# Only built on request (CI runs `docker build --target test .`). This is
# where the tests that need TeX Live, such as the file-access ones, run.
FROM tex AS test
WORKDIR /app
COPY --from=build /app /app
RUN npm test

# --- runtime: what actually runs on the server -----------------------------
FROM tex AS runtime
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/server/package.json server/
COPY --from=build /app/web/package.json web/
# Production dependencies only: no test runner, type checker or bundler.
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/shared shared
COPY --from=build /app/server/src server/src
COPY --from=build /app/web/dist web/dist
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data
EXPOSE 8080
ENTRYPOINT ["docker-entrypoint.sh"]
