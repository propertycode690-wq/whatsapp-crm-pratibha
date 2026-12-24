-- Task 5: Contact Group Management + Many-to-Many Contact Membership

CREATE TABLE "ContactGroup" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "name" VARCHAR(128) NOT NULL,
    "description" VARCHAR(512),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactGroup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ContactGroupMember" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "groupId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactGroupMember_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContactGroup_customerId_name_key" ON "ContactGroup"("customerId", "name");
CREATE INDEX "ContactGroup_customerId_idx" ON "ContactGroup"("customerId");

CREATE UNIQUE INDEX "ContactGroupMember_groupId_contactId_key" ON "ContactGroupMember"("groupId", "contactId");
CREATE INDEX "ContactGroupMember_customerId_groupId_idx" ON "ContactGroupMember"("customerId", "groupId");
CREATE INDEX "ContactGroupMember_customerId_contactId_idx" ON "ContactGroupMember"("customerId", "contactId");

ALTER TABLE "ContactGroup"
    ADD CONSTRAINT "ContactGroup_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ContactGroupMember"
    ADD CONSTRAINT "ContactGroupMember_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ContactGroupMember"
    ADD CONSTRAINT "ContactGroupMember_groupId_fkey"
    FOREIGN KEY ("groupId") REFERENCES "ContactGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ContactGroupMember"
    ADD CONSTRAINT "ContactGroupMember_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
