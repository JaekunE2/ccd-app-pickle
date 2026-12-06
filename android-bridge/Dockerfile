FROM alpine:3.20
RUN apk add --no-cache nodejs android-tools
WORKDIR /app
COPY bridge.js page.html ./
ENV BRIDGE_HOST=127.0.0.1 BRIDGE_PORT=18096 ADB_DEVICE=127.0.0.1:5555
CMD ["node", "bridge.js"]
