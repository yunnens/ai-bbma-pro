async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chat) {
    throw new Error("Missing Telegram secrets");
  }

  const response = await fetch(
    "https://api.exchange.coinbase.com/products/BTC-USD/ticker"
  );

  if (!response.ok) {
    throw new Error("Market connection failed");
  }

  const data = await response.json();
  const price = Number(data.price);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Invalid market price");
  }

  const message =
    "AI BBMA PRO\n" +
    "Market connection successful\n" +
    "BTC/USD: $" + price + "\n" +
    "Status: MONITORING TEST";

  const result = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chat,
        text: message
      })
    }
  );

  if (!result.ok) {
    throw new Error("Telegram delivery failed");
  }

  console.log("Market and Telegram test passed");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
