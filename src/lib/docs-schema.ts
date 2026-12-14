import { DateTime, Option, Schema } from "effect";

const nonEmptyText = Schema.String.check(Schema.isMinLength(1));
const calendarDate = Schema.String.check(
  Schema.makeFilter((value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return "Use a valid calendar date";
    return (
      Option.exists(
        DateTime.make(`${value}T00:00:00Z`),
        (date) => DateTime.formatIsoDateUtc(date) === value,
      ) || "Use a valid calendar date"
    );
  }),
);

export const docsSchema = Schema.Struct({
  title: nonEmptyText,
  icon: nonEmptyText,
  description: nonEmptyText,
  full: Schema.optional(Schema.Boolean),
  docType: Schema.Literals(["tutorial", "how-to", "reference", "explanation"]),
  appliesTo: nonEmptyText,
  reviewed: calendarDate,
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/u)),
});

export const docsFrontmatterSchema = Schema.toStandardSchemaV1(docsSchema);
