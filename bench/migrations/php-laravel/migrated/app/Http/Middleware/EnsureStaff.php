<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

class EnsureStaff
{
    public function handle(Request $request, Closure $next): Response
    {
        if (! $request->session()->has('user')) {
            return redirect('/entrar');
        }

        return $request->session()->get('role') === 'admin' ? $next($request) : response()->view('forbidden', [], 403);
    }
}
