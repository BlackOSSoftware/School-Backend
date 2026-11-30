import "dotenv/config";
import http from "node:http";
import mongoose from "mongoose";
import app from "./app.js";
import { connectDB } from "./config/database.js";
import { connectRedis, disconnectRedis } from "./config/redis.js";
import { initFirebaseAdmin } from "./config/firebase.js";

const PORT = Number(process.env.PORT || 4000);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 0);
const HEADERS_TIMEOUT_MS = Number(process.env.HEADERS_TIMEOUT_MS || 120000);

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
  process.exit(1);
});

mongoose.connection.on("disconnected", () => {
  console.error("MongoDB disconnected");
});
mongoose.connection.on("reconnected", () => {
  console.log("MongoDB reconnected");
});
mongoose.connection.on("error", (error) => {
  console.error("MongoDB connection error:", error?.message || error);
});

async function start() {
  try {
    console.log("Starting backend bootstrap...");
    await connectDB();

    await connectRedis();
    initFirebaseAdmin();

    const server = http.createServer(app);
    server.on("error", (error) => {
      if (error?.code === "EADDRINUSE") {
        console.error(`Port ${PORT} is already in use. Stop existing process or change PORT in .env`);
        process.exit(1);
      }
      console.error("HTTP server error:", error);
      process.exit(1);
    });
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = 65000;
    server.headersTimeout = HEADERS_TIMEOUT_MS;

    server.listen(PORT, () => {
      console.log(`Server running at http://localhost:${PORT}`);
    });

    const closeRedisAndExit = async () => {
      await disconnectRedis();
      process.exit(0);
    };

    process.on("SIGINT", closeRedisAndExit);
    process.on("SIGTERM", closeRedisAndExit);
  } catch (error) {
    console.error("Startup error:", error);
    process.exit(1);
  }
}

start();
