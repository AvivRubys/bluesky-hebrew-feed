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
| Small independent news outlets, and anything else that could go either way | no decision |

## Retraining

The training data is the `spam_reviews` table: every account with a decision, and its six facts. The commands use the database in `.env`. It has to be the server's own, because facts come from each account's first Hebrew posts in the `post` table.

```sh
npm run trainSpamModel
```

It prints how much spam is caught among accounts the model wasn't trained on, then writes `weights.ts`:

```
reviewing 10% of new accounts: 129 of 139
reviewing 15% of new accounts: 135 of 139
reviewing 20% of new accounts: 136 of 139
reviewing 25% of new accounts: 137 of 139
```

Compare it with the previous run before committing the new `weights.ts`. A change of one or two accounts is noise.

`isRandomNewAccount` marks accounts that were picked at random from new Hebrew posters. They set the cut-off, so don't set it on hand-picked accounts.

### Trying a new fact

1. Add it to `AccountFacts`, `FACT_NAMES`, `extractAccountFacts` and `describeFact` in `model.ts`.
2. Run `npm run fetchMissingSpamFacts`. Every account is now missing a fact, so all of them are fetched again, which takes about a minute. Accounts that no longer exist are skipped in training.
3. Run `npm run trainSpamModel` and keep the fact only if clearly more spam is caught.

### Changing how much you review

`SHARE_OF_NEW_ACCOUNTS_TO_REVIEW` in `train-spam-model.ts` sets the cut-off. It is 0.2, but about one in four new accounts is sent for review, because each is checked up to three times. Lower means fewer DMs and more missed spam.

### Looking for missed spam

The bot only sends flagged accounts, so check a few unflagged ones now and then. Each has a review page too. Use your own `FEEDGEN_HOSTNAME`:

```sql
SELECT 'https://FEEDGEN_HOSTNAME/spam-review/' || token, score
FROM spam_reviews WHERE "notifiedAt" IS NULL AND decision IS NULL
ORDER BY random() LIMIT 30;
```

To add an account the bot never checked, insert it and run `npm run fetchMissingSpamFacts`:

```sql
INSERT INTO spam_reviews (did, token, "checkedPostCount", score, facts, decision, "decidedAt")
VALUES ('did:plc:...', gen_random_uuid(), 0, 0, '{}', 'spam', now());
```

## Where the training data came from

Collected in December 2026 and labelled by reading each account's bio and posts:

- Spam: 59 accounts from the manual filter list, and 85 found among the accounts below.
- Normal: authors in the Hebrew feeds, and random accounts that the old greeter bot had welcomed.
- 1,472 of the random accounts were all read one by one. They are the ones marked `isRandomNewAccount`.
