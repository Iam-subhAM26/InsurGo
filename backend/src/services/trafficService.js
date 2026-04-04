/**
 * InsurGo — Mappls Traffic Disruption Service
 * ─────────────────────────────────────────────
 * Uses Mappls (MapMyIndia) REST API to detect severe traffic
 * incidents in a city bounding box.
 *
 * Docs: https://about.mappls.com/api/advanced-maps/traffic/
 *
 * Setup:
 *   1. Register at https://apis.mappls.com/console/
 *   2. Create an app — grab Client ID + Client Secret
 *   3. Add to .env:  MAPPLS_CLIENT_ID / MAPPLS_CLIENT_SECRET
 *
 * How disruption works:
 *   We count "severe" incidents (severity >= TRAFFIC_SEVERITY_MIN).
 *   If the count hits TRAFFIC_INCIDENT_THRESHOLD, we fire a trigger.
 */

const axios = require("axios");
const logger = require("../config/logger");

// ─── Config ───────────────────────────────────────────────
const CLIENT_ID = process.env.MAPPLS_CLIENT_ID;
const CLIENT_SECRET = process.env.MAPPLS_CLIENT_SECRET;

// Minimum Mappls severity level to count as "severe" (1–7 scale)
const SEVERITY_MIN = parseInt(process.env.TRAFFIC_SEVERITY_MIN) || 5;

// How many severe incidents in the bounding box = disruption
const INCIDENT_THRESHOLD = parseInt(process.env.TRAFFIC_INCIDENT_THRESHOLD) || 3;

// City bounding boxes  [minLng, minLat, maxLng, maxLat]
const CITY_BBOX = {
  Mumbai:    [72.775, 18.890, 73.050, 19.270],
  Delhi:     [76.840, 28.404, 77.350, 28.882],
  Bangalore: [77.460, 12.834, 77.780, 13.140],
  Chennai:   [80.155, 12.890, 80.320, 13.230],
  Hyderabad: [78.310, 17.280, 78.620, 17.550],
  Pune:      [73.730, 18.420, 74.000, 18.630],
};

// ─── OAuth token cache ────────────────────────────────────
let _accessToken = null;
let _tokenExpiry = 0;

const getAccessToken = async () => {
  if (_accessToken && Date.now() < _tokenExpiry) return _accessToken;

  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error("Mappls credentials not configured (MAPPLS_CLIENT_ID / MAPPLS_CLIENT_SECRET)");
  }

  const { data } = await axios.post(
    "https://outpost.mappls.com/api/security/oauth/token",
    new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 8000,
    }
  );

  _accessToken = data.access_token;
  // Refresh 60 s before actual expiry
  _tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  logger.debug("Mappls access token refreshed");
  return _accessToken;
};

// ─── Main function ────────────────────────────────────────

/**
 * Fetch current traffic incidents for a city.
 *
 * @param {string} city  - One of the keys in CITY_BBOX (default "Mumbai")
 * @returns {Object}     - Parsed incident summary + threshold result
 */
const getCityTraffic = async (city = "Mumbai") => {
  try {
    const bbox = CITY_BBOX[city] || CITY_BBOX.Mumbai;
    const bboxStr = bbox.join(",");

    const token = await getAccessToken();

    const { data } = await axios.get(
      `https://apis.mappls.com/advancedmaps/v1/${token}/traffics/`,
      {
        params: { bbox: bboxStr },
        timeout: 10000,
      }
    );

    // Mappls returns { trafficIncidents: [...] }
    const allIncidents = data.trafficIncidents || [];

    // Filter by severity
    const severeIncidents = allIncidents.filter(
      (inc) => (inc.severity || 0) >= SEVERITY_MIN
    );

    const thresholdBreached = severeIncidents.length >= INCIDENT_THRESHOLD;

    logger.info(
      `Traffic [${city}]: ${allIncidents.length} incidents total | ` +
      `${severeIncidents.length} severe (≥${SEVERITY_MIN}) | ` +
      `threshold ${INCIDENT_THRESHOLD} | breached: ${thresholdBreached}`
    );

    return {
      city,
      incidentCount: allIncidents.length,
      severeIncidentCount: severeIncidents.length,
      severityMin: SEVERITY_MIN,
      threshold: INCIDENT_THRESHOLD,
      thresholdBreached,
      topIncidents: severeIncidents.slice(0, 5).map((inc) => ({
        description: inc.description || inc.type || "Traffic incident",
        severity: inc.severity,
        lat: inc.lat || inc.geometry?.coordinates?.[1],
        lng: inc.lng || inc.geometry?.coordinates?.[0],
      })),
      raw: data,
    };
  } catch (error) {
    logger.error(`TrafficService error [${city}]: ${error.message}`);
    throw new Error(`Mappls API failed: ${error.message}`);
  }
};

/**
 * Quick health-check — verifies credentials are working.
 * Returns true/false rather than throwing.
 */
const pingMappls = async () => {
  try {
    await getAccessToken();
    return true;
  } catch {
    return false;
  }
};

module.exports = { getCityTraffic, pingMappls, INCIDENT_THRESHOLD, SEVERITY_MIN };
