const mongoose = require("mongoose");

const eventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      // ── "traffic" added as the 4th parametric trigger ──
      enum: ["rain", "flood", "aqi", "curfew", "traffic"],
    },
    severity: {
      type: String,
      enum: ["low", "moderate", "high", "extreme"],
      default: "moderate",
    },

    // Raw API data
    rawData: {
      // rain / flood
      rainfallMm: { type: Number },
      weatherDescription: { type: String },
      // aqi
      aqiValue: { type: Number },
      aqiPollutant: { type: String },
      // traffic
      incidentCount: { type: Number },
      severeIncidentCount: { type: Number },
      topIncidents: [{ type: mongoose.Schema.Types.Mixed }],
      // generic admin note (manual triggers)
      adminNote: { type: String },
    },

    // Location
    city: { type: String, default: "Mumbai" },
    zones: [{ type: String }],
    lat: { type: Number },
    lng: { type: Number },

    // Duration
    detectedAt: { type: Date, default: Date.now },
    resolvedAt: { type: Date },
    durationHours: { type: Number },
    isActive: { type: Boolean, default: true },

    // Trigger details
    triggerValue: { type: Number },     // e.g. 65 mm | 320 AQI | 5 incidents
    triggerThreshold: { type: Number }, // e.g. 60    | 300     | 3
    source: { type: String },           // "openweather" | "waqi" | "mappls" | "manual"

    // Processing
    claimsProcessed: { type: Number, default: 0 },
    totalPayoutProcessed: { type: Number, default: 0 },
    isProcessed: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Compute severity from trigger value vs threshold
eventSchema.methods.computeSeverity = function () {
  const ratio = this.triggerValue / this.triggerThreshold;
  if (ratio < 1.2) return "moderate";
  if (ratio < 1.5) return "high";
  return "extreme";
};

module.exports = mongoose.model("Event", eventSchema);
