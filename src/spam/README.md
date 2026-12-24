# Spam detector

Finds new Hebrew accounts that mostly post advertising or news, and asks for a human decision on each one.

1. `detector.ts` checks an account after its 1st, 3rd and 10th Hebrew post.
2. `model.ts` turns the profile and posts into six facts, and the facts into a score.
3. If the score is above `suspiciousAbove`, the bot sends a DM with a link to the review page (`src/api/spam-review.ts`).
4. Your decision is saved in the `spam_reviews` table. `src/filtered-users.ts` hides the accounts you filtered from the feeds, within 10 minutes. Both kinds of decision are used for retraining. To change one, open its link again.

The model is a logistic regression: a weighted sum of the six facts. Its numbers live in `weights.ts`, which is generated. Don't edit it by hand.

## Turning it on

Set `SPAM_DETECTOR_ENABLED=true` and `FILTERED_USERS_UPDATER=true`.

The bot sends DMs from the `BLUESKY_CLIENT_LOGIN_IDENTIFIER` account to the `FEEDGEN_PUBLISHER_DID` account. For that:

- The bot's app password needs "Allow access to your direct messages".
- Your account has to accept messages from the bot, for example by following it.

## What counts as spam

| Account | Label |
| --- | --- |
| Businesses, including one-person ones, and deal or coupon feeds | spam |
| News aggregators and automated news feeds | spam |
| Podcasts and blogs announcing new episodes or posts | spam |
| Non-profits, institutes and campaigns sharing their own work | spam |
| Big official news outlets, such as Kan | normal |
| People promoting their own work, such as artists and writers | normal |
| Hobby bots | normal |
| Small independent news outlets, and anything else that could go either way | unclear |

## Retraining

| File | What it is |
| --- | --- |
| `scripts/spam-training-data.json` | One line per account: its DID, its label, and its six facts. Not in the repository, because it labels real accounts |
| `scripts/fetch-spam-training-data.ts` | Adds your decisions from the database in `.env`, and fills in missing facts from Bluesky |
| `scripts/train-spam-model.ts` | Reports how well the model does, then writes `weights.ts` |

Put your private copy of `spam-training-data.json` in `scripts/`, then run:

```sh
npm run fetchSpamTrainingData
npm run trainSpamModel
```

`trainSpamModel` prints how much spam is caught among accounts the model wasn't trained on:

```
reviewing 10% of new accounts: 130 of 146
reviewing 15% of new accounts: 140 of 146
reviewing 20% of new accounts: 142 of 146
reviewing 25% of new accounts: 143 of 146
```

Compare it with the previous run before committing the new `weights.ts`, the only file that changes in the repository. A change of one or two accounts is noise.

### Adding an account by hand

Add a line without facts to `spam-training-data.json`, then run both commands:

```json
{"did":"did:plc:...","label":"spam","isRandomNewAccount":false}
```

- `label` is `spam`, `normal`, or `unclear`. Unclear accounts are kept but not trained on.
- `isRandomNewAccount` is `true` only for accounts picked at random from new Hebrew posters. They set the cut-off, so adding hand-picked accounts there would skew it.

### Trying a new fact

1. Add it to `AccountFacts`, `FACT_NAMES`, `extractAccountFacts` and `describeFact` in `model.ts`.
2. Run `fetchSpamTrainingData`. Every account is now missing a fact, so all of them are fetched again, which takes about three minutes. Accounts that no longer exist are skipped in training.
3. Run `trainSpamModel` and keep the fact only if clearly more spam is caught.

### Changing how much you review

`SHARE_OF_NEW_ACCOUNTS_TO_REVIEW` in `train-spam-model.ts` sets the cut-off. It is 0.2, so about one in five new accounts is sent for review. Lower means fewer DMs and more missed spam.

### Looking for missed spam

The review page only shows flagged accounts, so check a few unflagged ones now and then, and add any spam by hand:

```sql
SELECT 'https://bsky.app/profile/' || did, score
FROM spam_reviews WHERE "notifiedAt" IS NULL
ORDER BY random() LIMIT 30;
```

## Where the training data came from

Collected in December 2026 and labelled by reading each account's bio and posts:

- Spam: 59 accounts from the manual filter list, and 87 found among the accounts below.
- Normal: authors in the Hebrew feeds, and random accounts that the greeter bot had welcomed.
- 1,472 of the random accounts were all read one by one. They are the ones marked `isRandomNewAccount`.
