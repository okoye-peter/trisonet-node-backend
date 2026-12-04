import { z } from "zod";

const optionalText = (max: number) =>
    z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

const requiredText = (message: string, max = 255) => z.string().trim().min(2, message).max(max);

export const EMPLOYMENT_STATUSES = ["employed", "self_employed", "student", "unemployed", "retired"] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number];

/** The extra details asked for each employment status. Keys are stored as-is in coop_memberships.form_data. */
export const employmentDetailSchemas = {
    employed: z.object({
        jobTitle: requiredText("Enter your job title"),
        employerName: requiredText("Enter your employer's name"),
        employmentType: z.enum(["Full-time", "Part-time", "Contract"], { error: "Choose your employment type" }),
        officeAddress: requiredText("Enter your office address", 1000),
    }),
    self_employed: z.object({
        businessName: requiredText("Enter your business name"),
        natureOfBusiness: requiredText("Tell us what your business does"),
        businessAddress: requiredText("Enter your business address", 1000),
        yearsInBusiness: z.coerce.number().int().min(0, "Years in business can't be negative").max(100).optional().nullable(),
        cacNumber: optionalText(50),
    }),
    student: z.object({
        institution: requiredText("Enter your school or institution"),
        courseOfStudy: requiredText("Enter your course of study"),
        level: optionalText(50),
        expectedGraduation: optionalText(20),
    }),
    unemployed: z.object({
        previousOccupation: optionalText(255),
        meansOfSupport: requiredText("Tell us how you currently support yourself"),
    }),
    retired: z.object({
        previousOccupation: requiredText("Enter what you did before retiring"),
        formerEmployer: optionalText(255),
    }),
} satisfies Record<EmploymentStatus, z.ZodTypeAny>;

export const coopMembershipSchema = z.object({
    body: z.object({
        employmentStatus: z.enum(EMPLOYMENT_STATUSES, { error: "Choose your employment status" }),
        employmentDetails: z.record(z.string(), z.unknown()).default({}),
        residentialAddress: z.string().trim().min(5, "Enter your residential address").max(1000),
        referrerPim: z.string().trim().max(30).optional().nullable(),
    }).superRefine((body, ctx) => {
        // Check the details against the chosen status's own fields.
        const result = employmentDetailSchemas[body.employmentStatus].safeParse(body.employmentDetails);
        if (!result.success) {
            for (const issue of result.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: ["employmentDetails", ...issue.path] });
        }
    }),
});

const pimField = z.string().trim().min(1, "Enter a PIM ID").max(30);

// At least 2 cooperative members, by PIM ID; CoopService checks who they are.
export const coopLoanRequestSchema = z.object({
    body: z.object({
        guarantorPims: z.array(pimField, { error: "Add your guarantors" })
            .min(2, "Add at least 2 guarantors")
            .max(5, "You can add up to 5 guarantors"),
    }),
});

export const coopGuarantorLookupSchema = z.object({
    query: z.object({ pim: pimField }),
});

export const coopAddGuarantorSchema = z.object({
    body: z.object({ pim: pimField }),
});

const guarantorRowParams = z.object({ id: z.string().regex(/^[0-9]+$/, "Invalid guarantor") });

export const coopRemoveGuarantorSchema = z.object({ params: guarantorRowParams });

export const coopAcceptGuaranteeSchema = z.object({
    params: guarantorRowParams,
    body: z.object({
        pin: z.string().regex(/^[0-9]{4}$/, "Enter your 4-digit transaction PIN"),
    }),
});

export const coopDeclineGuaranteeSchema = z.object({
    params: guarantorRowParams,
    body: z.object({
        reason: optionalText(255),
    }),
});

export const coopPaymentChannelSchema = z.object({
    body: z.object({
        channel: z.enum(["bank_transfer", "card"], { message: "Choose bank transfer or card" }),
    }),
});

export const coopPaymentReferenceSchema = z.object({
    params: z.object({
        reference: z.string().regex(/^COOP[A-Z0-9]+$/, "Invalid payment reference"),
    }),
});

// No plan limits: the member chooses. ₦100 is the smallest payment we take; the top only stops typing mistakes.
const savingsAmount = z.coerce.number()
    .min(100, "The smallest amount you can save is ₦100")
    .max(10_000_000_000, "That amount is too large");

export const coopTopUpSchema = z.object({
    body: z.object({
        amount: savingsAmount,
        channel: z.enum(["bank_transfer", "card"], { message: "Choose bank transfer or card" }),
    }),
});

export const coopJoinPlanSchema = z.object({
    params: z.object({
        planId: z.string().regex(/^[0-9]+$/, "Invalid plan"),
    }),
});

// The PIN is only needed when there is money to send (a plan with nothing saved is just closed).
export const coopWithdrawSavingsSchema = z.object({
    body: z.object({
        pin: z.string().regex(/^[0-9]{4}$/, "Enter your 4-digit transaction PIN").optional(),
    }).optional(),
});

export const coopLoanWithdrawSchema = z.object({
    body: z.object({
        amount: z.coerce.number().min(500, "Minimum withdrawal is ₦500"),
        pin: z.string().regex(/^[0-9]{4}$/, "Enter your 4-digit transaction PIN"),
    }),
});


export const coopRepayPaymentSchema = z.object({
    body: z.object({
        channel: z.enum(["bank_transfer", "card"], { message: "Choose bank transfer or card" }),
        amount: z.coerce.number().positive("Enter an amount to repay"),
    }),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a valid date").optional();
export const coopHistorySchema = z.object({
    query: z.object({
        status: z.enum(["completed", "withdrawn", "abandoned"]).optional(),
        q: z.string().trim().max(100).optional(),
        from: isoDate,
        to: isoDate,
        sort: z.enum(["newest", "oldest"]).optional(),
        page: z.coerce.number().int().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(50).optional(),
    }).refine((q) => !q.from || !q.to || q.from <= q.to, { message: "The start date must be before the end date" }),
});
