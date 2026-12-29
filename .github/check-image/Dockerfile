FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node-base

# Verified Rust 1.100.1 Linux x64 components. Keep the compiler out of the final image.
FROM node-base AS tools
ADD --checksum=sha256:11c38d8d8e935a7ad871227d51053eb7f8d0a9e3c998b6f500d7ad35eb4120d9 \
    https://static.rust-lang.org/dist/2026-11-27/rustc-1.100.1-x86_64-unknown-linux-gnu.tar.gz /rustc.tgz
ADD --checksum=sha256:e73a3fd54bc05f9924f8ba7307409aede3ce58752f70f58582ed6f2e0f44cb16 \
    https://static.rust-lang.org/dist/2026-11-27/rustfmt-1.100.1-x86_64-unknown-linux-gnu.tar.gz /rustfmt.tgz
RUN mkdir /tools && cd /tools \
    && tar --strip-components=2 -xzf /rustc.tgz --wildcards '*/rustc/lib/librustc_driver-*.so' '*/rustc/lib/libLLVM*.so*' \
    && tar --strip-components=2 -xzf /rustfmt.tgz --wildcards '*/rustfmt-preview/bin/rustfmt' \
    && mkdir -p share/doc/rust && tar --strip-components=1 -C share/doc/rust -xzf /rustc.tgz --wildcards "rustc-*/LICENSE-*" "rustc-*/COPYRIGHT" \
    && ./bin/rustfmt --version

FROM node-base AS format
COPY --from=tools /tools/ /usr/local/
USER node
RUN printf 'fn main(){}' | rustfmt --edition 2021 | grep -Fx 'fn main() {}'

FROM format AS browser
USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-noto-cjk ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/diffs
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=ca \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
RUN chmod 0644 package.json package-lock.json
ENV CHROMIUM=/usr/bin/chromium NPM_CONFIG_OFFLINE=true
USER node
