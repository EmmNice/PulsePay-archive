/**
 * Checkout routing.
 *
 * Two public entry points, both read-only:
 *
 *   /c/:paymentId   a specific payment — the hosted checkout a merchant redirects to
 *   /l/:linkId      a shared payment link's terms
 *
 * Anything else is a dead link rather than a redirect, because guessing where a payer meant to
 * go is how somebody pays the wrong invoice.
 *
 * There is deliberately no navigation, no shell and no account menu: a payer is here for one
 * transaction and every extra affordance is a way to lose them.
 */
import { Route, Switch } from "wouter";
import { Checkout } from "./pages/Checkout.js";
import { PaymentLink } from "./pages/PaymentLink.js";
import { NotFound } from "./pages/NotFound.js";

export function App() {
  return (
    <Switch>
      <Route path="/c/:paymentId">{(params) => <Checkout paymentId={params.paymentId!} />}</Route>
      <Route path="/l/:linkId">{(params) => <PaymentLink linkId={params.linkId!} />}</Route>
      <Route>
        <NotFound />
      </Route>
    </Switch>
  );
}
