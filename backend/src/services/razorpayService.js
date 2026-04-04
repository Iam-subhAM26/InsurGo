/**
 * InsurGo × Razorpay Integration
 * ──────────────────────────────────────────────────────────
 *
 * Two separate Razorpay APIs are used here:
 *
 *   A) Razorpay Orders API  — collect PREMIUM from workers
 *      Needs: RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET
 *      Available as soon as you create a Razorpay sandbox account.
 *
 *   B) Razorpay X (Payouts API) — send PAYOUTS to worker bank accounts
 *      Needs: RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET + RAZORPAY_ACCOUNT_NUMBER
 *      The account number is the "current account" in your Razorpay X dashboard.
 *      If it is NOT set, payouts are SIMULATED (safe for early-stage testing).
 *
 * Razorpay X Docs: https://razorpay.com/docs/api/x/payouts/
 */

const Razorpay = require("razorpay");
const axios = require("axios");
const logger = require("../config/logger");

// ─── Lazy-init Razorpay SDK (for Orders / premium collection) ─────
let _razorpay = null;
const getRazorpay = () => {
  if (!_razorpay) {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set");
    }
    _razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return _razorpay;
};

// ─── Base64 auth for Payout API ───────────────────────────
const getAuthHeader = () => {
  const creds = `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`;
  return `Basic ${Buffer.from(creds).toString("base64")}`;
};

const RAZORPAY_API = "https://api.razorpay.com/v1";

// ─── A) Premium Collection (Orders API) ──────────────────

/**
 * Create a Razorpay Order so a worker can pay their weekly premium.
 * Only needs KEY_ID + KEY_SECRET — no account number required.
 *
 * @param {number} amountInPaise - e.g. 4900 for ₹49
 * @param {string} policyRef     - internal reference
 */
const createPremiumOrder = async (amountInPaise, policyRef) => {
  try {
    const order = await getRazorpay().orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: `premium_${policyRef}`.slice(0, 40), // Razorpay max 40 chars
      notes: { policy_id: policyRef, type: "weekly_premium" },
    });
    return order;
  } catch (error) {
    logger.error(`createPremiumOrder error: ${error.message}`);
    throw new Error(`Failed to create payment order: ${error.message}`);
  }
};

/**
 * Verify Razorpay payment signature after premium checkout.
 */
const verifyPaymentSignature = ({ orderId, paymentId, signature }) => {
  const crypto = require("crypto");
  const body = `${orderId}|${paymentId}`;
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest("hex");
  return expected === signature;
};

// ─── B) Payouts API (Razorpay X) ─────────────────────────
// These functions require RAZORPAY_ACCOUNT_NUMBER.
// triggerService.js checks for the env var before calling them
// and falls back to simulation when it is absent.

/**
 * Create or fetch a Razorpay Contact for the worker.
 */
const getOrCreateContact = async (user) => {
  try {
    const { data } = await axios.post(
      `${RAZORPAY_API}/contacts`,
      {
        name: user.name,
        contact: user.phone,
        type: "employee",
        reference_id: user._id.toString(),
        notes: { platform: user.deliveryPlatform || "gig_worker" },
      },
      { headers: { Authorization: getAuthHeader(), "Content-Type": "application/json" } }
    );
    return data.id;
  } catch (error) {
    logger.error(`getOrCreateContact error: ${error.message}`);
    throw new Error(`Failed to create Razorpay contact: ${error.message}`);
  }
};

/**
 * Create a Fund Account for a worker (link their bank account).
 * Required once before the first payout.
 *
 * @param {Object} user - User document with bankAccount details
 * @returns {string} fundAccountId
 */
const createFundAccount = async (user) => {
  try {
    const contactId = await getOrCreateContact(user);
    const { data } = await axios.post(
      `${RAZORPAY_API}/fund_accounts`,
      {
        contact_id: contactId,
        account_type: "bank_account",
        bank_account: {
          name: user.bankAccount.accountHolderName || user.name,
          ifsc: user.bankAccount.ifsc,
          account_number: user.bankAccount.accountNumber,
        },
      },
      { headers: { Authorization: getAuthHeader(), "Content-Type": "application/json" } }
    );
    logger.info(`Fund account created: ${data.id} for user ${user._id}`);
    return data.id;
  } catch (error) {
    const msg = error.response?.data?.description || error.message;
    logger.error(`createFundAccount error: ${msg}`);
    throw new Error(`Failed to create fund account: ${msg}`);
  }
};

/**
 * Initiate a payout to a worker's bank account via Razorpay X.
 * Requires RAZORPAY_ACCOUNT_NUMBER to be set.
 *
 * @param {Object} params
 * @param {string} params.fundAccountId - Razorpay fund account ID
 * @param {number} params.amountInPaise - Amount in paise
 * @param {string} params.claimId       - Our claim ID (idempotency key)
 * @param {string} params.workerName    - Worker name for logs
 */
const initiatePayout = async ({ fundAccountId, amountInPaise, claimId, workerName }) => {
  if (!process.env.RAZORPAY_ACCOUNT_NUMBER) {
    throw new Error(
      "RAZORPAY_ACCOUNT_NUMBER is not set. " +
      "Add your Razorpay X current account number to .env, " +
      "or leave it unset to use simulated payouts during development."
    );
  }

  try {
    const { data } = await axios.post(
      `${RAZORPAY_API}/payouts`,
      {
        account_number: process.env.RAZORPAY_ACCOUNT_NUMBER,
        fund_account_id: fundAccountId,
        amount: amountInPaise,
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        queue_if_low_balance: true,
        narration: `InsurGo Claim ${claimId}`,
        notes: { claim_id: claimId, worker: workerName, source: "InsurGo" },
      },
      {
        headers: {
          Authorization: getAuthHeader(),
          "Content-Type": "application/json",
          "X-Payout-Idempotency": claimId, // prevent duplicate payouts
        },
      }
    );

    logger.info(
      `Payout initiated: ${data.id} | ₹${amountInPaise / 100} → ${workerName} | status: ${data.status}`
    );

    return { razorpayPayoutId: data.id, status: data.status, utr: data.utr, mode: data.mode };
  } catch (error) {
    const msg = error.response?.data?.description || error.message;
    logger.error(`initiatePayout error: ${msg}`);
    throw new Error(`Payout failed: ${msg}`);
  }
};

/**
 * Check status of an existing payout.
 */
const getPayoutStatus = async (payoutId) => {
  try {
    const { data } = await axios.get(`${RAZORPAY_API}/payouts/${payoutId}`, {
      headers: { Authorization: getAuthHeader() },
    });
    return { status: data.status, utr: data.utr, failureReason: data.failure_reason };
  } catch (error) {
    logger.error(`getPayoutStatus error: ${error.message}`);
    throw new Error(`Could not fetch payout status: ${error.message}`);
  }
};

module.exports = {
  createFundAccount,
  initiatePayout,
  getPayoutStatus,
  createPremiumOrder,
  verifyPaymentSignature,
};
