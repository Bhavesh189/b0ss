/*
  Razorpay Checkout (the popup). Loaded only when someone actually buys, from
  Razorpay's own CDN. The popup's success callback is NOT proof of payment:
  tokens are credited by the server when Razorpay's signed webhook arrives,
  so after the popup closes we just poll the purchase status.
*/
const SCRIPT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let loading = null;

function loadScript() {
  if (window.Razorpay) return Promise.resolve();
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        loading = null;
        reject(new Error('Could not load the payment window. Check your connection and try again.'));
      };
      document.head.appendChild(script);
    });
  }
  return loading;
}

/** Opens the popup for an order from POST /wallet/topups. Resolves 'paid' | 'dismissed'. */
export async function openRazorpayCheckout(intent, { name, email } = {}) {
  await loadScript();
  return new Promise((resolve, reject) => {
    const checkout = new window.Razorpay({
      key: intent.keyId,
      order_id: intent.orderId,
      amount: intent.amount,
      currency: intent.currency,
      name: intent.name ?? 'B0SS',
      description: intent.description,
      prefill: { name, email },
      handler: () => resolve('paid'),
      modal: { ondismiss: () => resolve('dismissed') },
    });
    checkout.on('payment.failed', (event) => reject(new Error(event?.error?.description || 'The payment failed.')));
    checkout.open();
  });
}
