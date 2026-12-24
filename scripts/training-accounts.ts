import fs from 'fs';
import path from 'path';
import { AccountFacts, FACT_NAMES } from '../src/spam/model';

export type TrainingAccount = {
  did: string;
  label: 'spam' | 'normal' | 'unclear';
  isRandomNewAccount: boolean;
  facts?: Partial<AccountFacts>;
};

const DATA_PATH = path.join(__dirname, 'spam-training-data.json');

export function readTrainingData(): TrainingAccount[] {
  return JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
}

export function writeTrainingData(accounts: TrainingAccount[]) {
  const lines = accounts.map((account) => JSON.stringify(account));
  fs.writeFileSync(DATA_PATH, `[\n${lines.join(',\n')}\n]\n`);
}

export function hasAllFacts(
  account: TrainingAccount,
): account is TrainingAccount & { facts: AccountFacts } {
  return FACT_NAMES.every((name) => account.facts?.[name] !== undefined);
}
