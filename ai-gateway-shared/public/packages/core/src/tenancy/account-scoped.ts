import type { AccountId } from "./account-id.js";

// TenantScoped for a service the products share, which knows a customer by account id only.
export interface AccountScoped<AccountView> {
  forAccount(accountId: AccountId): AccountView;
}

// A narrow dependency on some of an account view's methods, so a fake implements only those.
export type PickForAccount<
  Scoped extends AccountScoped<object>,
  Keys extends keyof ReturnType<Scoped["forAccount"]>,
> = AccountScoped<Pick<ReturnType<Scoped["forAccount"]>, Keys>>;
