import { Redis } from "@upstash/redis";
import nodemailer from "nodemailer";
import { randomUUID } from "node:crypto";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string"
      ? JSON.parse(req.body)
      : req.body;

    if (body?.event !== "payment_intent.status.updated") {
      return res.status(200).json({ ignored: true });
    }

    const paymentId = body?.data?.id;

    if (typeof paymentId !== "string" || !paymentId) {
      return res.status(400).json({ error: "Missing payment ID" });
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
      return res.status(404).json({ error: "Order not found" });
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

      if (current.status === "sent") {
        return res.status(200).json({ alreadySent: true });
      }

      if (current.test !== false) {
        await redis.set(orderKey, {
          ...current,
          status: "test_completed"
        });

        return res.status(200).json({ test: true });
      }

      if (payment.test !== false) {
        throw new Error("Live payment not confirmed");
      }

      const bookUrl = new URL(process.env.BOOK_BLOB_URL);
      bookUrl.search = "";

      if (
        bookUrl.protocol !== "https:" ||
        !bookUrl.hostname.endsWith(".private.blob.vercel-storage.com")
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
        to: current.email,
        subject: "Your copy of THE VISITOR",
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
        status: "sent",
        sentAt: new Date().toISOString()
      });

      return res.status(200).json({ success: true });

    } finally {
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        [lockKey],
        [lockId]
      );
    }

  } catch (error) {
    console.error("Webhook processing failed");
    return res.status(500).json({
      error: "Unable to process payment"
    });
  }
}
