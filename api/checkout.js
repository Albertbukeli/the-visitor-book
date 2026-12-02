import { Redis } from "@upstash/redis";
import { randomUUID } from "node:crypto";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string"
      ? JSON.parse(req.body)
      : req.body;

    const email = String(body?.email || "").trim();

    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Invalid email" });
    }

    const redis = new Redis({
      url: process.env.KV_REST_API_URL,
      token: process.env.KV_REST_API_TOKEN
    });

    const orderId = randomUUID();
    const base = "https://the-visitor-book.vercel.app";

    const response = await fetch(
      "https://api-v2.ziina.com/api/payment_intent",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.ZIINA_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          amount: 2500,
          currency_code: "AED",
          message: "THE VISITOR - Ebook",
          success_url: `${base}/success.html?order=${orderId}`,
          cancel_url: base,
          failure_url: base,
          allow_tips: false,
          test: true
        })
      }
    );

   
if (!response.ok) {
  console.error("Ziina API status:", response.status);
  return res.status(502).json({
    error: "Unable to create payment"
  });
}


    const payment = await response.json();

    if (!payment.id || !payment.redirect_url) {
      throw new Error("Invalid payment response");
    }

    await redis.set(`order:${orderId}`, {
      email,
      paymentId: payment.id,
      amount: 2500,
      currency: "AED",
      status: "pending",
      test: true
    });

    await redis.set(`payment:${payment.id}`, orderId);

    return res.status(200).json({
      redirect_url: payment.redirect_url
    });

  } catch {
    return res.status(500).json({
      error: "Unable to process order"
    });
  }
}
