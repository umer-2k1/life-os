import { getDataSource } from "@/db/data-source";
import { Profile } from "@/db/entities";
import { env } from "@/lib/env";
import { hashPin, isSixDigitPin, verifyPinHash } from "@/lib/pin";
import { AppError } from "./errors";
import { ensureBootstrap } from "./bootstrap";

async function profile(): Promise<Profile | null> {
  const ds = await getDataSource();
  return ds.getRepository(Profile).findOneBy({ id: env().OWNER_USER_ID });
}

export async function hasPin(): Promise<boolean> {
  await ensureBootstrap();
  const row = await profile();
  return Boolean(row?.pin_hash);
}

/** First launch: the owner chooses the only PIN. There is no default. */
export async function setInitialPin(pin: string): Promise<void> {
  if (!isSixDigitPin(pin)) {
    throw new AppError("BAD_REQUEST", "PIN must be exactly 6 digits.");
  }
  await ensureBootstrap();
  const row = await profile();
  if (!row) throw new AppError("NOT_FOUND", "Profile not found.");
  if (row.pin_hash) {
    throw new AppError("CONFLICT", "A PIN is already set.");
  }
  const ds = await getDataSource();
  await ds.getRepository(Profile).update({ id: row.id }, { pin_hash: hashPin(pin) });
}

export async function verifyPin(pin: string): Promise<boolean> {
  if (!isSixDigitPin(pin)) return false;
  await ensureBootstrap();
  const row = await profile();
  return verifyPinHash(pin, row?.pin_hash);
}

export async function changePin(current: string, next: string): Promise<void> {
  if (!isSixDigitPin(next)) {
    throw new AppError("BAD_REQUEST", "New PIN must be exactly 6 digits.");
  }
  if (next === current) {
    throw new AppError("BAD_REQUEST", "New PIN must be different.");
  }
  if (!(await verifyPin(current))) {
    throw new AppError("BAD_REQUEST", "Current PIN is wrong.");
  }
  const row = await profile();
  if (!row) throw new AppError("NOT_FOUND", "Profile not found.");
  const ds = await getDataSource();
  await ds.getRepository(Profile).update({ id: row.id }, { pin_hash: hashPin(next) });
}
