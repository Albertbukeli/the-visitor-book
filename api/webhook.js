import { Redis } from "@upstash/redis";
import nodemailer from "nodemailer";
import {
  randomUUID,
  createHmac,
  timingSafeEqual
} from "node:crypto";

export const config = {
  api: {
    bodyParser: false
  }
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    const secret = process.env.ZIINA_WEBHOOK_SECRET;

    if (!secret) {
      throw new Error("Missing webhook secret");
    }

    const chunks = [];
    let size = 0;

    for await (const chunk of req) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;

      if (size > 1048576) {
        return res.status(413).end();
      }

      chunks.push(buffer);
    }

    const rawBody = Buffer.concat(chunks);
    const signature = req.headers["x-hmac-signature"];

    if (
      typeof signature !== "string" ||
      !/^[a-fA-F0-9]{64}$/.test(signature)
    ) {
      return res.status(401).json({
        error: "Invalid signature"
      });
    }

    const expected = createHmac("sha256", secret)
      .update(rawBody)
      .digest();

    const received = Buffer.from(signature, "hex");

    if (!timingSafeEqual(expected, received)) {
      return res.status(401).json({
        error: "Invalid signature"
      });
    }

    const body = JSON.parse(rawBody.toString("utf8"));

    if (body?.event !== "payment_intent.status.updated") {
      return res.status(200).json({ ignored: true });
    }

    const paymentId = body?.data?.id;

    if (typeof paymentId !== "string" || !paymentId) {
      return res.status(400).json({
        error: "Missing payment ID"
      });
    }

    const redis = new Redis({
      url: process.env.KV_REST_API_URL,
      token: process.env.KV_REST_API_TOKEN
    });

    const orderId = await redis.get(`payment:${paymentId}`);

    if (!orderId) {
      return res.status(200).json({ ignored: true });
    }

    const orderKey = `order:${orderId}`;
    const order = await redis.get(orderKey);

    if (!order || order.paymentId !== paymentId) {
      return res.status(404).json({
        error: "Order not found"
      });
    }

    const verification = await fetch(
      `https://api-v2.ziina.com/api/payment_intent/${encodeURIComponent(paymentId)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.ZIINA_API_KEY}`
        }
      }
    );

    if (!verification.ok) {
      throw new Error("Payment verification failed");
    }

    const payment = await verification.json();

    if (
      payment.id !== paymentId ||
      payment.status !== "completed" ||
      payment.amount !== 2500 ||
      payment.currency_code !== "AED"
    ) {
      return res.status(200).json({ ignored: true });
    }

    const lockKey = `delivery:${orderId}`;
    const lockId = randomUUID();

    const locked = await redis.set(lockKey, lockId, {
      nx: true,
      ex: 600
    });

    if (!locked) {
      return res.status(503).json({ retry: true });
    }

    try {
      const current = await redis.get(orderKey);

      if (!current || current.paymentId !== paymentId) {
        throw new Error("Order unavailable");
      }

      if (
        current.status === "sent" ||
        current.status === "test_sent"
      ) {
        return res.status(200).json({ alreadySent: true });
      }

      // Only test deliveries are enabled for now.
      if (current.test !== true) {
        throw new Error("Live delivery disabled");
      }

      const testEmail = String(
        process.env.TEST_DELIVERY_EMAIL || ""
      ).trim().toLowerCase();

      const customerEmail = String(
        current.email || ""
      ).trim().toLowerCase();

      if (!testEmail || customerEmail !== testEmail) {
        await redis.set(orderKey, {
          ...current,
          status: "test_completed"
        });

        return res.status(200).json({
          test: true,
          delivery: false
        });
      }

      const bookUrl = new URL(process.env.BOOK_BLOB_URL);
      bookUrl.search = "";

      if (
        bookUrl.protocol !== "https:" ||
        !bookUrl.hostname.endsWith(
          ".private.blob.vercel-storage.com"
        )
      ) {
        throw new Error("Invalid book URL");
      }

      const file = await fetch(bookUrl, {
        headers: {
          Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`
        },
        redirect: "error"
      });

      if (!file.ok) {
        throw new Error("Book unavailable");
      }

      const pdf = Buffer.from(await file.arrayBuffer());

      if (pdf.subarray(0, 5).toString() !== "%PDF-") {
        throw new Error("Invalid PDF file");
      }

      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: process.env.GMAIL_USER,
          pass: process.env.GMAIL_APP_PASSWORD
        },
        connectionTimeout: 15000,
        socketTimeout: 30000
      });

      await transporter.sendMail({
        from: `"Albert Bucheli" <${process.env.GMAIL_USER}>`,
        to: testEmail,
        subject: "[TEST] Your copy of THE VISITOR",
        text: "Thank you for purchasing THE VISITOR by Albert Bucheli. Your ebook is attached. Enjoy reading!",
        attachments: [
          {
            filename: "THE VISITOR - Albert Bucheli.pdf",
            content: pdf,
            contentType: "application/pdf"
          }
        ]
      });

      await redis.set(orderKey, {
        ...current,
        status: "test_sent",
        sentAt: new Date().toISOString()
      });

      return res.status(200).json({
        success: true,
        test: true
      });

    } finally {
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        [lockKey],
        [lockId]
      );
    }

  } catch (error) {
    const safeMessages = [
  "Missing webhook secret",
  "Payment verification failed",
  "Order unavailable",
  "Live delivery disabled",
  "Invalid book URL",
  "Invalid URL",
  "Book unavailable",
  "Invalid PDF file"
];

console.error("Webhook processing failed", {
  name: error?.name,
  reason: safeMessages.includes(error?.message)
    ? error.message
    : "Unexpected error",
  code: error?.code,
  responseCode: error?.responseCode
});
    return res.status(500).json({
      error: "Unable to process payment"
    });
  }
}
