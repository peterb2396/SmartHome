const mongoose = require("mongoose");
require('dotenv').config()

// Retries until Atlas is reachable. Mongoose does NOT retry a failed
// initial connection on its own, and the whole boot sequence in
// api/index.js depends on this succeeding (settings, thermostat, RS485…).
async function dbConnect() {
  for (let attempt = 1; ; attempt++) {
    try {
      await mongoose.connect(process.env.MONGO_URI, {
        dbName: process.env.APP_NAME.replace(" ", ""),
        serverSelectionTimeoutMS: 15000,
      });
      console.log("Successfully connected to MongoDB Atlas!");
      return;
    } catch (error) {
      console.error(`Unable to connect to MongoDB Atlas (attempt ${attempt}), retrying in 30s:`, error.message);
      await new Promise(r => setTimeout(r, 30000));
    }
  }
}

module.exports = dbConnect;
