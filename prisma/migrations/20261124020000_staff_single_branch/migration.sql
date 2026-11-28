-- One branch per staff member: at most one staff_assignments row per user.
CREATE UNIQUE INDEX "staff_assignments_userId_key" ON "staff_assignments"("userId");
