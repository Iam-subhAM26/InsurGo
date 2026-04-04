/**
 * InsurGo Automated Trigger Service
 * ────────────────────────────────────────────────────────
 * Pipeline (runs every 15 min via cron):
 *   1. Poll OpenWeather → check rain/flood threshold
 *   2. Poll WAQI        → check AQI threshold
 *   3. Poll Mappls      → check traffic incident threshold   ← NEW
 *   4. If any threshold breached → create/update Event
 *   5. Find all workers in affected zones with active policies
 *   6. For each eligible worker → run fraud check → compute payout
 *   7. Auto-approve (score ≤ 20) → initiate Razorpay payout
 *   8. Flag others for manual review or reject
 */

const logger = require("../config/logger");
const User = require("../models/User");
const Policy = require("../models/Policy");
const Event = require("../models/Event");
const Claim = require("../models/Claim");
const { getCurrentWeather } = require("./weatherService");
const { getCityAQI } = require("./aqiService");
const { getCityTraffic } = require("./trafficService");
const { calculatePayout } = require("./premiumService");
const { evaluateFraud } = require("./fraudService");
const { createFundAccount, initiatePayout } = require("./razorpayService");

const CITIES = ["Mumbai"]; // Extend to support more cities

// ─── Main pipeline ────────────────────────────────────────

const runTriggerPipeline = async () => {
  logger.info("🔄 Trigger pipeline started...");
  for (const city of CITIES) {
    await checkAndProcessCity(city);
  }
  logger.info("✅ Trigger pipeline complete.");
};

const checkAndProcessCity = async (city) => {
  // ── 1. Weather (OpenWeather) ──────────────────────────
  try {
    const weather = await getCurrentWeather(city);
    logger.info(
      `Weather [${city}]: ${weather.rainfallMm}mm | threshold: ${weather.threshold}mm | breached: ${weather.thresholdBreached}`
    );
    if (weather.thresholdBreached) {
      await processDisruption({
        type: weather.triggerType, // "rain" or "flood"
        city,
        triggerValue: weather.rainfallMm,
        triggerThreshold: weather.threshold,
        source: "openweather",
        rawData: {
          rainfallMm: weather.rainfallMm,
          weatherDescription: weather.description,
        },
        lat: weather.lat,
        lng: weather.lng,
      });
    }
  } catch (error) {
    logger.error(`Weather check failed [${city}]: ${error.message}`);
  }

  // ── 2. AQI (WAQI) ─────────────────────────────────────
  try {
    const aqi = await getCityAQI(city.toLowerCase());
    logger.info(
      `AQI [${city}]: ${aqi.aqiValue} | threshold: ${aqi.threshold} | breached: ${aqi.thresholdBreached}`
    );
    if (aqi.thresholdBreached) {
      await processDisruption({
        type: "aqi",
        city,
        triggerValue: aqi.aqiValue,
        triggerThreshold: aqi.threshold,
        source: "waqi",
        rawData: {
          aqiValue: aqi.aqiValue,
          aqiPollutant: aqi.dominantPollutant,
        },
        lat: aqi.lat,
        lng: aqi.lng,
      });
    }
  } catch (error) {
    logger.error(`AQI check failed [${city}]: ${error.message}`);
  }

  // ── 3. Traffic (Mappls) ──────────────────────────────
  // Skipped gracefully if MAPPLS_CLIENT_ID is not configured
  if (process.env.MAPPLS_CLIENT_ID && process.env.MAPPLS_CLIENT_SECRET) {
    try {
      const traffic = await getCityTraffic(city);
      logger.info(
        `Traffic [${city}]: ${traffic.severeIncidentCount} severe incidents | threshold: ${traffic.threshold} | breached: ${traffic.thresholdBreached}`
      );
      if (traffic.thresholdBreached) {
        await processDisruption({
          type: "traffic",
          city,
          triggerValue: traffic.severeIncidentCount,
          triggerThreshold: traffic.threshold,
          source: "mappls",
          rawData: {
            incidentCount: traffic.incidentCount,
            severeIncidentCount: traffic.severeIncidentCount,
            topIncidents: traffic.topIncidents,
          },
          lat: null,
          lng: null,
        });
      }
    } catch (error) {
      logger.error(`Traffic check failed [${city}]: ${error.message}`);
    }
  } else {
    logger.debug("Traffic check skipped — MAPPLS_CLIENT_ID not set");
  }
};

// ─── Process a confirmed disruption ──────────────────────

const processDisruption = async ({
  type, city, triggerValue, triggerThreshold, source, rawData, lat, lng,
}) => {
  logger.info(`🚨 Disruption: type=${type} | city=${city} | value=${triggerValue}`);

  // Avoid duplicate event for same type + city within last 2 hours
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  let event = await Event.findOne({
    type,
    city,
    isActive: true,
    detectedAt: { $gte: twoHoursAgo },
  });

  if (!event) {
    const ratio = triggerValue / triggerThreshold;
    const severity = ratio >= 1.5 ? "extreme" : ratio >= 1.2 ? "high" : "moderate";

    event = await Event.create({
      type,
      city,
      severity,
      rawData,
      triggerValue,
      triggerThreshold,
      source,
      lat,
      lng,
      zones: [`${city}-All`],
    });
    logger.info(`📋 New event created: ${event._id} | ${type} in ${city}`);
  } else {
    logger.info(`ℹ️ Reusing existing event: ${event._id}`);
  }

  // Find workers with active policies, in this city, active in last 60 min
  const sixtyMinsAgo = new Date(Date.now() - 60 * 60 * 1000);

  const activePolicies = await Policy.find({ isActive: true, premiumPaid: true })
    .populate({
      path: "userId",
      match: {
        "location.city": city,
        lastActiveAt: { $gte: sixtyMinsAgo },
        isBlocked: false,
      },
    })
    .lean();

  const eligiblePolicies = activePolicies.filter(
    (p) => p.userId !== null && p.endDate > new Date() && p.startDate <= new Date()
  );

  logger.info(`👥 Eligible workers: ${eligiblePolicies.length}`);

  for (const policy of eligiblePolicies) {
    await processSingleWorkerClaim(policy, event);
  }

  await Event.findByIdAndUpdate(event._id, {
    claimsProcessed: eligiblePolicies.length,
    isProcessed: true,
  });
};

// ─── Single worker claim ──────────────────────────────────

const processSingleWorkerClaim = async (policy, event) => {
  const user = policy.userId;
  try {
    // Skip duplicate
    const existing = await Claim.findOne({ userId: user._id, eventId: event._id });
    if (existing) {
      logger.debug(`Duplicate claim skipped: user ${user._id} / event ${event._id}`);
      return;
    }

    const eventDurationHours = event.durationHours || 2;
    const alreadyPaid = policy.totalPayoutThisPeriod || 0;
    const payoutCalc = calculatePayout(policy, eventDurationHours, alreadyPaid);

    if (payoutCalc.payoutAmount <= 0) {
      logger.info(`User ${user._id}: weekly cap reached — skipping`);
      return;
    }

    const recentClaims = await Claim.find({ userId: user._id })
      .sort({ createdAt: -1 }).limit(20).lean();

    const fraudResult = evaluateFraud(user, policy, event, null, recentClaims);

    const claim = await Claim.create({
      userId: user._id,
      policyId: policy._id,
      eventId: event._id,
      eligibleHours: payoutCalc.eligibleHours,
      coveragePerHour: payoutCalc.coveragePerHour,
      grossPayout: payoutCalc.grossPayout,
      payoutAmount: payoutCalc.payoutAmount,
      fraudScore: fraudResult.fraudScore,
      fraudFlags: fraudResult.fraudFlags,
      fraudDetails: fraudResult.details,
      status: mapActionToStatus(fraudResult.action),
      triggerSource: "auto",
    });

    logger.info(
      `📄 Claim: ${claim._id} | user: ${user._id} | ₹${payoutCalc.payoutAmount} | fraud: ${fraudResult.fraudScore} | action: ${fraudResult.action}`
    );

    if (fraudResult.action === "auto_approve") {
      await processPayout(claim, user, policy, payoutCalc.payoutAmount);
    } else if (fraudResult.action === "lock_account") {
      await User.findByIdAndUpdate(user._id, {
        isBlocked: true,
        blockReason: "Fraud ring detected by automated system",
      });
      logger.warn(`🔒 Account locked: ${user._id}`);
    }
  } catch (error) {
    logger.error(`Claim processing error for user ${user._id}: ${error.message}`);
  }
};

// ─── Razorpay payout ──────────────────────────────────────

/**
 * Initiate payout for an approved claim.
 * Falls back gracefully if Razorpay X credentials are not fully configured.
 */
const processPayout = async (claim, user, policy, amount) => {
  try {
    if (!user.bankAccount?.accountNumber || !user.bankAccount?.ifsc) {
      logger.warn(`User ${user._id} has no bank account — marking for manual review`);
      await Claim.findByIdAndUpdate(claim._id, {
        status: "manual_review",
        reviewNote: "No bank account on file — worker must add bank details",
      });
      return;
    }

    // If RAZORPAY_ACCOUNT_NUMBER is not set, simulate the payout (dev/test mode)
    if (!process.env.RAZORPAY_ACCOUNT_NUMBER) {
      logger.warn(
        `RAZORPAY_ACCOUNT_NUMBER not set — simulating payout of ₹${amount} for claim ${claim._id}`
      );
      await Claim.findByIdAndUpdate(claim._id, {
        status: "paid",
        paidAt: new Date(),
        processedAt: new Date(),
        razorpayPayoutId: `SIMULATED_${claim._id}`,
        razorpayPayoutStatus: "processed",
        reviewNote: "Payout simulated — Razorpay account number not configured",
      });
      await Policy.findByIdAndUpdate(policy._id, {
        $inc: { totalPayoutThisPeriod: amount, claimsThisPeriod: 1 },
      });
      logger.info(`💸 Simulated payout ₹${amount} → ${user.name}`);
      return;
    }

    // Real payout via Razorpay X
    let fundAccountId = user.razorpayFundAccountId;
    if (!fundAccountId) {
      fundAccountId = await createFundAccount(user);
      await User.findByIdAndUpdate(user._id, { razorpayFundAccountId: fundAccountId });
    }

    const payoutResult = await initiatePayout({
      fundAccountId,
      amountInPaise: amount * 100,
      claimId: claim._id.toString(),
      workerName: user.name,
    });

    await Claim.findByIdAndUpdate(claim._id, {
      status: "paid",
      paidAt: new Date(),
      processedAt: new Date(),
      razorpayPayoutId: payoutResult.razorpayPayoutId,
      razorpayPayoutStatus: payoutResult.status,
    });

    await Policy.findByIdAndUpdate(policy._id, {
      $inc: { totalPayoutThisPeriod: amount, claimsThisPeriod: 1 },
    });

    logger.info(`💸 Payout ₹${amount} → ${user.name} | Razorpay: ${payoutResult.razorpayPayoutId}`);
  } catch (error) {
    logger.error(`Payout failed for claim ${claim._id}: ${error.message}`);
    await Claim.findByIdAndUpdate(claim._id, {
      status: "manual_review",
      reviewNote: `Payout failed: ${error.message}`,
    });
  }
};

// ─── Helpers ──────────────────────────────────────────────

const mapActionToStatus = (action) => {
  const map = {
    auto_approve: "approved",
    manual_review: "manual_review",
    block_request_proof: "manual_review",
    reject_and_warn: "rejected",
    lock_account: "rejected",
  };
  return map[action] || "pending";
};

// ─── Manual trigger (for demo/testing) ───────────────────

const manualTrigger = async ({ type, city, triggerValue, adminNote }) => {
  const thresholds = { rain: 60, flood: 60, aqi: 300, curfew: 1, traffic: 3 };
  const threshold = thresholds[type] || 1;

  await processDisruption({
    type,
    city: city || "Mumbai",
    triggerValue: triggerValue || threshold * 1.5,
    triggerThreshold: threshold,
    source: "manual",
    rawData: { adminNote },
    lat: 19.076,
    lng: 72.877,
  });
};

module.exports = { runTriggerPipeline, manualTrigger, processPayout };
