-- A policy cm_svc (ALL, USING true, para public) deixava qualquer pessoa com a anon key ler,
-- alterar e apagar as métricas de todos os usuários. Ela existia para o service_role escrever,
-- mas o service_role ignora RLS: a policy não é necessária. Fica só a leitura do próprio dono (cm_sel).
DROP POLICY IF EXISTS cm_svc ON public.content_metrics;
