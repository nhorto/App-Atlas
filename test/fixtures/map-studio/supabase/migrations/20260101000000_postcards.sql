/** @fileoverview Creates the postcards table used by the studio. */
CREATE TABLE public.postcards (id uuid PRIMARY KEY, maker uuid, text text);
ALTER TABLE public.postcards ENABLE ROW LEVEL SECURITY;
CREATE POLICY "makers can list postcards" ON public.postcards FOR SELECT TO authenticated USING (true);
CREATE POLICY "makers can change postcards" ON public.postcards FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
