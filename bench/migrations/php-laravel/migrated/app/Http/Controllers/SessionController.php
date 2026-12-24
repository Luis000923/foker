<?php

namespace App\Http\Controllers;

use App\Models\User;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;
use Illuminate\View\View;

class SessionController
{
    public function create(): View
    {
        return view('login', ['error' => '', 'username' => '']);
    }

    public function store(Request $request): View|RedirectResponse
    {
        $username = trim((string) $request->input('username', ''));
        $user = User::firstWhere('username', $username);
        // The hashes of the original are bcrypt and are read as they are: nobody has to reset a password.
        if (! $user || ! password_verify((string) $request->input('password', ''), $user->password_hash)) {
            return view('login', ['error' => 'Usuario o contraseña incorrectos.', 'username' => $username]);
        }
        $request->session()->regenerate();
        $request->session()->put(['user' => $user->username, 'role' => $user->role]);

        return redirect('/prestamos');
    }

    public function destroy(Request $request): RedirectResponse
    {
        $request->session()->invalidate();

        return redirect('/');
    }
}
